// The scripts that send something, run as they are run on GitHub, against two made-up nodes over one EVM in memory: real deployments of the
// real bytecode at the addresses X Layer would give, a node that lies, one that loses its answer, and x402 Doctor's side made up too. No network.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { bytesToHex, createAccount, createAddressFromString } from "@ethereumjs/util";
import { encodeDeployData, encodeFunctionData, getContractAddress, keccak256, parseTransaction, recoverTransactionAddress, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import * as V from "../vault.mjs";
import { SellerList, VaultBadge, listKey, world } from "./world.mjs";

const here = fileURLToPath(new URL("..", import.meta.url)), DAY = 86400, today = Math.floor(Date.now() / 1000 / DAY), iso = (d) => new Date(d * DAY * 1000).toISOString().slice(0, 10);
// The scripts write next to themselves: they run in a copy.
const root = mkdtempSync(`${tmpdir()}/vault-scripts-`), dir = `${root}/contracts/agent-vault`;
mkdirSync(`${root}/lib`, { recursive: true }); mkdirSync(dir, { recursive: true });
for (const f of ["src", "out", "scripts", "build.mjs", "package.json"]) cpSync(here + f, `${dir}/${f}`, { recursive: true });
symlinkSync(`${here}node_modules`, `${dir}/node_modules`);
const BLOCKED = `${root}/lib/seller-list-blocked.json`, DEPLOYED = `${dir}/deployments.json`;
const blocklist = (o) => { writeFileSync(BLOCKED, JSON.stringify(o)); return createHash("sha256").update(JSON.stringify(Object.keys(o).sort())).digest("hex"); };
after(() => { rmSync(root, { recursive: true }); server.close(); });

const GAS = "5e".repeat(32), payer = privateKeyToAccount(`0x${GAS}`).address, at = createAddressFromString;
let w, S; // the chain, and what is wrong with the nodes and the server in this test
const reset = async (s = {}) => {
  w = await world(); w.now = today * DAY + 100;
  w.list = (await w.raw(null, encodeDeployData({ abi: SellerList.abi, bytecode: SellerList.bytecode, args: [listKey.hash] }))).createdAddress.toString(); // an empty one
  await w.evm.stateManager.putAccount(at(payer), createAccount({ balance: 10n ** 17n, nonce: 7n }));
  S = { sent: [], receipts: new Map(), asked: 0, answers: [], ...s };
};
const rpc = async (node, { method, params: [a, b] = [] }) => {
  const state = w.evm.stateManager, S_ = S;
  if (method === "eth_chainId") return S.chain ?? "0xc4";
  if (method === "eth_estimateGas") { if (S.refuse) throw new Error(S.refuse); return toHex(S.gas ?? 3_000_000); }
  if (method === "eth_gasPrice") return toHex(S.price ?? 20_000_000n);
  if (method === "eth_blockNumber") return toHex(S.sent.length + 1);
  if (method === "eth_getBalance") return toHex((await state.getAccount(at(a)))?.balance ?? 0n);
  if (method === "eth_getTransactionCount") return toHex(((await state.getAccount(at(a)))?.nonce ?? 0n) + (b === "pending" ? S.waits ?? 0n : 0n));
  if (method === "eth_getCode" && S.deaf?.(node)) throw new Error("busy");
  if (method === "eth_getCode") return S.code?.(node, a.toLowerCase()) ?? bytesToHex(await state.getCode(at(a)));
  if (method === "eth_getTransactionReceipt") return S.receipts.get(a) ?? null;
  if (method === "eth_call") { const r = await w.raw(a.to, a.data); return bytesToHex(r.execResult.returnValue); }
  if (method !== "eth_sendRawTransaction") throw new Error(`no ${method} here`);
  const hash = keccak256(a);
  if (!S.receipts.has(hash) && !S.drop) {
    const t = parseTransaction(a), from = await recoverTransactionAddress({ serializedTransaction: a }), account = await state.getAccount(at(from));
    assert.deepEqual([from, t.chainId, BigInt(t.nonce)], [payer, 196, account.nonce]);
    const r = await w.raw(t.to, t.data, { caller: at(from), value: t.value ?? 0n });
    const then = await state.getAccount(at(from)); then.nonce = BigInt(t.nonce) + 1n; await state.putAccount(at(from), then);
    S_.sent.push(t);
    S_.receipts.set(hash, { transactionHash: hash, blockNumber: toHex(S.sent.length), blockHash: hash, status: r.execResult.exceptionError ? "0x0" : "0x1", contractAddress: `0x${"be".repeat(20)}`, from, to: t.to ?? null, gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", transactionIndex: "0x0", logsBloom: `0x${"00".repeat(256)}`, type: "0x0",
      logs: (r.execResult.logs ?? []).map(([address, topics, data]) => ({ address: bytesToHex(address), topics: topics.map((x) => bytesToHex(x)), data: bytesToHex(data), blockNumber: "0x1", logIndex: "0x0", transactionIndex: "0x0", transactionHash: hash, blockHash: hash, removed: false })) });
  }
  if (S.lost) throw new Error("internal error");
  return hash;
};
let turn = Promise.resolve();
const server = createServer(async (req, res) => {
  let text = ""; for await (const c of req) text += c;
  const json = (body, status = 200) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.url === "/key") return S.key ? json(S.key, 503) : json({ key_hash: listKey.hash, public_key: listKey.publicKey });
  if (req.url === "/next") { const a = S.answers[Math.min(S.asked++, S.answers.length - 1)]; return json(a.body ?? a, a.status); }
  const one = JSON.parse(text);
  try { json({ jsonrpc: "2.0", id: one.id, result: await (turn = turn.catch(() => {}).then(() => rpc(req.url, one))) }); } catch (e) { json({ jsonrpc: "2.0", id: one.id, error: { code: -32000, message: e.message } }); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const run = (script, args = [], key = GAS) => new Promise((done) => {
  const p = spawn(process.execPath, [`scripts/${script}`, ...args], { cwd: dir, env: { PATH: process.env.PATH, VAULT_GAS_KEY: key, XLAYER_RPC_URLS: `${base}/a ${base}/b`, VAULT_KEY_URL: `${base}/key`, VAULT_LIST_URL: `${base}/next`, TEST_SPEED: "0.001" } });
  let out = ""; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (out += d));
  p.on("close", (code) => { assert.doesNotMatch(out, /5e5e5e5e/i, "the key is in the log"); done({ code, out }); });
});

test("deploy: both contracts stand where the account's numbers say, whatever a node says, and check.mjs agrees", async () => {
  await reset();
  assert.match((await run("deploy.mjs", ["--address"])).out, new RegExp(payer));
  const dry = await run("deploy.mjs", [listKey.hash, "--dry-run"]);
  assert.deepEqual([dry.code, S.sent.length, existsSync(DEPLOYED)], [0, 0, false], dry.out);
  const r = await run("deploy.mjs", [listKey.hash]);
  assert.equal(r.code, 0, r.out);
  const { xlayer } = JSON.parse(readFileSync(DEPLOYED, "utf8")), factory = getContractAddress({ from: payer, nonce: 8n });
  assert.deepEqual([xlayer.list, xlayer.factory, xlayer.code], [getContractAddress({ from: payer, nonce: 7n }), factory, getContractAddress({ from: factory, nonce: 1n })]);
  assert.equal((await w.call(SellerList, xlayer.list, "keyHash")).result, listKey.hash);
  assert.equal((await run("check.mjs")).code, 0);
  // One node with one other byte is enough to be told.
  for (const which of ["list", "factory", "code"]) {
    S.code = (node, a) => (node === "/b" && a === xlayer[which].toLowerCase() ? "0xfe" : undefined);
    const bad = await run("check.mjs");
    assert.equal(bad.code, 1); assert.match(bad.out, new RegExp(`${xlayer[which]} is not what src/ gives`));
  }
  S.code = undefined;
  // Without the Doctor's key there is nothing to compare with: that is no "all right".
  for (const key of [{ error: "not_configured" }, { key_hash: listKey.hash }]) { S.key = key; const r = await run("check.mjs"); assert.equal(r.code, 1); assert.match(r.out, /nothing compared/); }
  S.key = { public_key: `0x${"07".repeat(1952)}` }; assert.match((await run("check.mjs")).out, /has another key/);
  S.key = undefined;
  writeFileSync(DEPLOYED, JSON.stringify({ xlayer: { ...xlayer, code: xlayer.list } }));
  assert.match((await run("check.mjs")).out, /not the one this factory made/);
  rmSync(DEPLOYED);
});

test("deploy: nothing is written when the code is another, the key is another, the gas is dear or the chain is another", async () => {
  await reset({ code: (_n, a) => (a === getContractAddress({ from: payer, nonce: 7n }).toLowerCase() ? `0x${"fe".repeat(4972)}` : undefined) });
  const bad = await run("deploy.mjs", [listKey.hash]);
  assert.deepEqual([bad.code, existsSync(DEPLOYED)], [1, false]); assert.match(bad.out, /Don't use it/);
  await reset({ deaf: (node) => node === "/b" }); // could not compare is another thing than wrong: the addresses are there, and nobody must deploy twice
  const deaf = await run("deploy.mjs", [listKey.hash]);
  assert.deepEqual([deaf.code, existsSync(DEPLOYED), S.sent.length], [1, false, 2]);
  assert.match(deaf.out, /Don't deploy again/); assert.doesNotMatch(deaf.out, /Don't use it/);
  assert.equal(JSON.parse(deaf.out.slice(deaf.out.indexOf("{\n"), deaf.out.indexOf("\n}\n") + 3)).xlayer.list, getContractAddress({ from: payer, nonce: 7n }));
  await reset();
  assert.match((await run("deploy.mjs", [`0x${"12".repeat(32)}`])).out, /not the key x402 Doctor has/);
  S.price = 10n ** 12n; assert.match((await run("deploy.mjs", [listKey.hash])).out, /above the cap/);
  S.price = undefined; S.chain = "0x1"; assert.match((await run("deploy.mjs", [listKey.hash])).out, /not X Layer/);
  assert.equal(S.sent.length, 0);
  for (const key of ["5e5e5e5ezz", "ff".repeat(32), ""]) assert.equal((await run("deploy.mjs", ["--address"], key)).code, 1);
});

test("the badge: next to what is there, for its vaults, once; compared byte for byte", async () => {
  await reset(); await run("deploy.mjs", [listKey.hash]); const before = JSON.parse(readFileSync(DEPLOYED, "utf8")).xlayer, n = S.sent.length;
  const dry = await run("deploy-badge.mjs", ["--dry-run"]); assert.deepEqual([dry.code, S.sent.length, JSON.parse(readFileSync(DEPLOYED, "utf8")).xlayer], [0, n, before], dry.out);
  // Wrong code, or nothing to compare with: nothing is written.
  const where = getContractAddress({ from: payer, nonce: 9n });
  S.code = (_n, a) => (a === where.toLowerCase() ? "0xfe" : undefined); const bad = await run("deploy-badge.mjs"); assert.equal(bad.code, 1); assert.match(bad.out, /Don't use it/);
  S.code = (_n, a) => (a === getContractAddress({ from: payer, nonce: 10n }).toLowerCase() ? "0x" : a === where.toLowerCase() ? "0xfe" : undefined); const slow = await run("deploy-badge.mjs"); assert.equal(slow.code, 1); assert.match(slow.out, /could not be compared.*Don't deploy again/); assert.doesNotMatch(slow.out, /Don't use it/);
  S.code = (_n, a) => ([9n, 10n].some((n) => a === getContractAddress({ from: payer, nonce: n }).toLowerCase()) ? "0xfe" : undefined); // the two of before are not in the way of the rest
  assert.equal(JSON.parse(readFileSync(DEPLOYED, "utf8")).xlayer.badge, undefined);
  const r = await run("deploy-badge.mjs"); assert.equal(r.code, 0, r.out);
  const { badge, ...rest } = JSON.parse(readFileSync(DEPLOYED, "utf8")).xlayer;
  assert.deepEqual([badge, rest.list, rest.code, rest.transactions.length], [getContractAddress({ from: payer, nonce: 11n }), before.list, before.code, 3]);
  assert.equal((await w.call(VaultBadge, badge, "code")).result, before.code);
  assert.match((await run("check.mjs")).out, new RegExp(`${badge} \\(badge\\)`));
  S.code = (node, a) => (node === "/b" && a === badge.toLowerCase() ? "0xfe" : undefined); const other = await run("check.mjs"); assert.equal(other.code, 1); assert.match(other.out, /VaultBadge at .* is not what src\/ gives/); S.code = undefined;
  const again = await run("deploy-badge.mjs"); assert.equal(again.code, 1); assert.match(again.out, /there is a badge contract already/);
  // And while one is still on its way nothing is sent.
  writeFileSync(DEPLOYED, JSON.stringify({ xlayer: before })); S.waits = 1n; const count = S.sent.length, waits = await run("deploy-badge.mjs"); S.waits = 0n;
  assert.deepEqual([waits.code, S.sent.length], [1, count]); assert.match(waits.out, /still on its way/);
  // Before the pull request with its address is merged the file doesn't know it, but the chain does.
  writeFileSync(DEPLOYED, JSON.stringify({ xlayer: before })); const had = S.sent.length, twice = await run("deploy-badge.mjs");
  assert.deepEqual([twice.code, S.sent.length], [1, had]); assert.match(twice.out, new RegExp(`there is a badge contract already, and deployments.json doesn't have it yet: 0x`));
  // For vaults whose code isn't ours: not at all.
  writeFileSync(DEPLOYED, JSON.stringify({ xlayer: { ...before, code: before.list } })); const sent = S.sent.length;
  assert.equal((await run("deploy-badge.mjs")).code, 1); assert.equal(S.sent.length, sent);
  rmSync(DEPLOYED);
});

const signed = ({ sequence = 1, scanDay = today, sellers = w.sellers, to = w.list, value = "0", block = blocklist({}) } = {}) => ({
  current: false, blocklist: block, next: { tested: iso(scanDay) },
  transaction: { to, value, data: encodeFunctionData({ abi: SellerList.abi, functionName: "publish", args: [BigInt(sequence), sellers.root, sellers.total, scanDay, listKey.publicKey, V.signDigest(listKey, V.listDigest({ chainId: 196, list: w.list, sequence, root: sellers.root, total: sellers.total, scanDay }))] }) },
});
const current = (tested, block = blocklist({})) => ({ current: true, blocklist: block, on_chain: { sequence: 3, total: 3, tested } });
const start = async (s) => { await reset(s); writeFileSync(DEPLOYED, JSON.stringify({ xlayer: { list: w.list } })); };

test("publish: what x402 Doctor signed is on chain after, also when the node loses its answer; a dry run sends nothing", async () => {
  await start(); S.answers = [signed()];
  assert.deepEqual([(await run("publish-list.mjs", ["--dry-run"])).code, S.sent.length], [0, 0]);
  const r = await run("publish-list.mjs");
  assert.equal(r.code, 0, r.out); assert.equal((await w.call(SellerList, w.list, "root")).result, w.sellers.root);
  await start({ lost: true }); S.answers = [signed()];
  const lost = await run("publish-list.mjs");
  assert.deepEqual([lost.code, S.sent.length], [0, 1], lost.out);
  await start(); S.answers = [signed({ sequence: 5 })]; // in a block, but refused by the contract
  const refused = await run("publish-list.mjs"); assert.equal(refused.code, 1); assert.match(refused.out, /but it failed/);
  await start({ drop: true }); S.answers = [signed()];
  assert.match((await run("publish-list.mjs")).out, /not in a block/);
});

test("publish: only a publish() on the list, without coins, within the cap", async () => {
  await start();
  const other = signed(); other.transaction.data = encodeFunctionData({ abi: SellerList.abi, functionName: "changeKey", args: [1n, "0x", "0x", "0x", "0x"] });
  for (const [answer, say] of [[signed({ to: w.factory }), /not a call to the list/], [{ ...signed(), transaction: { ...signed().transaction, value: "1" } }, /not a call to the list/], [other, /not publish/]]) { S.answers = [answer]; const r = await run("publish-list.mjs"); assert.equal(r.code, 1); assert.match(r.out, say); }
  S.answers = [signed()]; S.price = 10n ** 11n;
  assert.match((await run("publish-list.mjs")).out, /above the cap/);
  assert.equal(S.sent.length, 0);
});

test("publish: a list that stands still is an error, not \"up to date\"", async () => {
  await start(); S.answers = [current(iso(today))];
  assert.equal((await run("publish-list.mjs")).code, 0);
  S.answers = [current(iso(today - 1))]; assert.equal((await run("publish-list.mjs")).code, 0);
  for (const tested of [iso(today - 2), null]) { S.answers = [current(tested)]; const r = await run("publish-list.mjs"); assert.equal(r.code, 1); assert.match(r.out, /vaults stop paying/); }
  S.asked = 0; S.answers = [{ status: 503, body: { message: "stale\n::error::made up" } }];
  const r = await run("publish-list.mjs");
  assert.deepEqual([r.code, S.asked, /^::error::made up/m.test(r.out)], [1, 4, false], r.out);
});

test("publish: before the very first list a missing file is no fault, after it it is", async () => {
  await start(); const none = { status: 503, body: { error: "no_file", message: "can't be read" } };
  S.asked = 0; S.answers = [none]; const r = await run("publish-list.mjs", ["--patient"]);
  assert.deepEqual([r.code, S.asked, S.sent.length], [0, 1, 0], r.out); assert.match(r.out, /nothing published/);
  S.answers = [signed()]; assert.equal((await run("publish-list.mjs")).code, 0);
  S.answers = [none]; assert.equal((await run("publish-list.mjs")).code, 1);
});

test("publish: waits for the server to know the scan or the blocklist, and sends an old scan only to take a seller off", async () => {
  await start(); S.answers = [current(iso(today - 1)), current(iso(today - 1)), signed()];
  assert.equal((await run("publish-list.mjs", ["--patient"])).code, 0);
  assert.deepEqual([S.asked, S.sent.length], [3, 1]);
  await start(); const old = signed({ block: blocklist({}) }), block = blocklist({ "0xAbC": "stolen key" });
  S.answers = [old]; assert.match((await run("publish-list.mjs")).out, /blocklist of this commit/); assert.equal(S.sent.length, 0);
  S.asked = 0; S.answers = [old, old, signed({ block, scanDay: today - 3 })];
  const r = await run("publish-list.mjs", ["--patient"]);
  assert.deepEqual([r.code, S.sent.length], [1, 1]); assert.match(r.out, /published without the blocked seller/);
});
