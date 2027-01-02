// VaultBadge: a badge in an ordinary wallet that names a vault, with two signatures, and that stays where it is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAddressFromString, hexToBytes } from "@ethereumjs/util";
import { concatHex, hashTypedData, keccak256, parseSignature, serializeSignature, toHex, zeroAddress, zeroHash } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { compile } from "../build.mjs";
import * as V from "../vault.mjs";
import { AgentVault, CHAIN, HOME, VaultBadge, agent, other, owner, thief, world } from "./world.mjs";

const wallet = privateKeyToAccount(`0x${"77".repeat(32)}`), second = privateKeyToAccount(`0x${"88".repeat(32)}`);
const ID = (w) => BigInt(w.vault);
const ask = async (w, fn, args, extra) => { const r = await w.call(VaultBadge, w.badge, fn, args, extra); return r.ok ? r.result : r.error; };
// A claim as a wallet and an owner sign it; `signed` is what the wallet signed differently, `approved` what the owner did.
async function claim(w, { to = wallet, by = to, key = owner, vault = w.vault, deadline = w.now + 600, signed = {}, approved = {}, signature } = {}) {
  const number = await ask(w, "numberOf", [vault]), ownerHash = (await w.call(AgentVault, vault, "ownerKeyHash")).result ?? key.hash;
  signature ??= await by.signTypedData(V.badgeForWallet({ chainId: CHAIN, badge: w.badge, wallet: to.address, vault, ownerHash, number, deadline, ...signed }));
  return [vault, to.address, signature, V.approveBadge(key, { chainId: CHAIN, badge: w.badge, number, deadline, action: V.badgeActions.claim(vault, to.address), ...approved })];
}
const drop = async (w, { key = owner, vault = w.vault, deadline = w.now + 600, approved = {} } = {}) =>
  [vault, V.approveBadge(key, { chainId: CHAIN, badge: w.badge, number: await ask(w, "numberOf", [vault]), deadline, action: V.badgeActions.drop(vault), ...approved })];

test("the owner and a wallet sign, anybody sends it, and the wallet has the badge", async () => {
  const w = await world();
  assert.equal(HOME, wallet.address);
  assert.deepEqual(await ask(w, "badgeOf", [w.vault]), [zeroAddress, 0n, zeroHash, false]);
  assert.equal((await w.call(VaultBadge, w.badge, "claim", await claim(w))).ok, true);
  assert.deepEqual(w.said.map((e) => [e.eventName, e.args]), [["Transfer", { from: zeroAddress, to: wallet.address, tokenId: ID(w) }], ["Locked", { tokenId: ID(w) }]]);
  assert.deepEqual(await ask(w, "badgeOf", [w.vault]), [wallet.address, BigInt(w.now), owner.hash, true]);
  assert.equal(await ask(w, "ownerOf", [ID(w)]), wallet.address);
  assert.equal(await ask(w, "balanceOf", [wallet.address]), 1n);
  assert.equal(await ask(w, "totalSupply"), 1n);
  assert.equal(await ask(w, "claim", await claim(w)), "AlreadyThere");
});

test("the wallet's words are the ones the contract asks for", async () => {
  const w = await world(), deadline = 1234567n;
  const data = V.badgeForWallet({ chainId: CHAIN, badge: w.badge, wallet: wallet.address, vault: w.vault, ownerHash: owner.hash, number: 3, deadline });
  assert.equal(await ask(w, "walletDigest", [wallet.address, w.vault, owner.hash, 3n, deadline]), hashTypedData(data));
  assert.equal(await ask(w, "ownerMessage", [V.badgeActions.drop(w.vault), 3n, deadline]), V.badgeMessage({ chainId: CHAIN, badge: w.badge, number: 3, deadline, action: V.badgeActions.drop(w.vault) }));
});

test("it can't be transferred, sold or lent", async () => {
  const w = await world();
  await w.call(VaultBadge, w.badge, "claim", await claim(w));
  const me = w.from(wallet.address), both = [wallet.address, second.address, ID(w)];
  assert.equal(await ask(w, "transferFrom", both, me), "NotTransferable");
  assert.equal(await ask(w, "approve", [second.address, ID(w)], me), "NotTransferable");
  assert.equal(await ask(w, "setApprovalForAll", [second.address, true], me), "NotTransferable");
  const abi = (n) => ({ abi: VaultBadge.abi.filter((f) => f.name !== "safeTransferFrom" || f.inputs.length === n) });
  assert.equal((await w.call(abi(3), w.badge, "safeTransferFrom", both, me)).error, "NotTransferable");
  assert.equal((await w.call(abi(4), w.badge, "safeTransferFrom", [...both, "0x"], me)).error, "NotTransferable");
  assert.equal(await ask(w, "ownerOf", [ID(w)]), wallet.address);
  assert.equal(await ask(w, "locked", [ID(w)]), true);
  assert.equal(await ask(w, "getApproved", [ID(w)]), zeroAddress);
  assert.equal(await ask(w, "isApprovedForAll", [wallet.address, second.address]), false);
  for (const fn of ["locked", "ownerOf", "getApproved", "tokenURI"]) assert.equal(await ask(w, fn, [5n]), "NoBadge", fn);
  assert.equal(await ask(w, "balanceOf", [zeroAddress]), "NoBadge");
  for (const [id, yes] of [["0x01ffc9a7", true], ["0x80ac58cd", true], ["0x5b5e139f", true], ["0xb45a3c0e", true], ["0xffffffff", false], ["0x780e9d63", false]]) assert.equal(await ask(w, "supportsInterface", [id]), yes, id);
});

test("no badge without the owner's post-quantum key", async () => {
  const w = await world(), no = async (o, want) => assert.equal(await ask(w, "claim", await claim(w, o)), want, Object.keys(o).join());
  await no({ key: other }, "BadSignature");
  await no({ approved: { chainId: 1 } }, "BadSignature");
  await no({ approved: { badge: w.list } }, "BadSignature");
  await no({ approved: { number: 1 } }, "BadSignature");
  await no({ approved: { action: V.badgeActions.claim(w.vault, second.address) } }, "BadSignature"); // for another wallet
  await no({ approved: { action: V.badgeActions.drop(w.vault) } }, "BadSignature");
  await no({ deadline: w.now - 1 }, "Expired");
  // A signature for the vault itself is none for the badge, and the other way round.
  const args = await claim(w), action = V.badgeActions.claim(w.vault, wallet.address);
  args[3] = V.approve(owner, { chainId: CHAIN, vault: w.badge, nonce: 0, deadline: w.now + 600, action });
  assert.equal(await ask(w, "claim", args), "BadSignature");
  assert.equal((await w.call(AgentVault, w.vault, "withdraw", [w.token, HOME, 1n, V.approveBadge(owner, { chainId: CHAIN, badge: w.vault, number: 0, deadline: w.now + 600, action: V.actions.withdraw(w.token, HOME, 1n) })])).error, "BadSignature");
  // Another deadline than the signed one.
  const later = await claim(w); later[3] = { ...later[3], deadline: later[3].deadline + 1n };
  assert.equal(await ask(w, "claim", later), "BadSignature");
  assert.equal(await ask(w, "totalSupply"), 0n);
});

test("no badge in a wallet that didn't ask for it", async () => {
  const w = await world(), no = async (o) => assert.equal(await ask(w, "claim", await claim(w, o)), "BadWalletSignature", JSON.stringify(Object.keys(o)));
  await no({ by: thief });
  await no({ by: agent });
  for (const signed of [{ chainId: 1 }, { badge: w.list }, { wallet: second.address }, { vault: w.list }, { ownerHash: other.hash }, { number: 1 }, { deadline: w.now + 601 }]) await no({ signed });
  await no({ signature: "0x" });
  await no({ signature: `0x${"00".repeat(65)}` });
  // Address 0 is what a broken signature gives: nobody has that wallet.
  assert.equal(await ask(w, "claim", await claim(w, { to: { address: zeroAddress }, signature: `0x${"00".repeat(65)}` })), "BadWalletSignature");
  // The second form of a good signature.
  const good = await claim(w), s = parseSignature(good[2]), N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const twin = [...good]; twin[2] = serializeSignature({ r: s.r, s: toHex(N - BigInt(s.s), { size: 32 }), v: s.v === 27n ? 28n : 27n });
  assert.equal(await ask(w, "claim", twin), "BadWalletSignature");
  const long = [...good]; long[2] = concatHex([good[2], "0x00"]);
  assert.equal(await ask(w, "claim", long), "BadWalletSignature");
  assert.equal(await ask(w, "claim", good), undefined); // and the good one works
});

test("a vault that isn't one of ours", async () => {
  const w = await world();
  const fake = compile("tests").contracts.FakeVault, at = await w.deploy(fake, [owner.hash]);
  assert.equal(await ask(w, "claim", await claim(w, { vault: at })), "NotAVault");
  assert.equal(await ask(w, "claim", await claim(w, { vault: w.code })), "NotAVault"); // the shared code itself
  assert.equal(await ask(w, "claim", await claim(w, { vault: second.address })), "NotAVault"); // nothing there
  assert.equal(await ask(w, "drop", await drop(w, { vault: at })), "NotAVault");
});

test("each signature works once", async () => {
  const w = await world(), first = await claim(w);
  assert.equal(await ask(w, "claim", first), undefined);
  assert.equal(await ask(w, "drop", await drop(w)), undefined);
  assert.equal(await ask(w, "claim", first), "BadSignature"); // not back by somebody who kept it
  const away = await drop(w);
  assert.equal(await ask(w, "claim", await claim(w)), undefined);
  assert.equal(await ask(w, "drop", away), "BadSignature"); // signed for the number before
});

test("the owner moves it to another wallet, which agrees too, or takes it back", async () => {
  const w = await world();
  await ask(w, "claim", await claim(w));
  assert.equal(await ask(w, "claim", await claim(w, { to: second, by: wallet })), "BadWalletSignature");
  w.now += 86400;
  assert.equal(await ask(w, "claim", await claim(w, { to: second })), undefined);
  assert.deepEqual(w.said.map((e) => e.eventName === "Transfer" && [e.args.from, e.args.to]), [[wallet.address, zeroAddress], [zeroAddress, second.address], false]);
  assert.deepEqual([await ask(w, "balanceOf", [wallet.address]), await ask(w, "balanceOf", [second.address]), await ask(w, "totalSupply")], [0n, 1n, 1n]);
  assert.equal(await ask(w, "drop", await drop(w, { key: other })), "BadSignature");
  assert.equal(await ask(w, "drop", await drop(w)), undefined);
  assert.deepEqual([await ask(w, "balanceOf", [second.address]), await ask(w, "totalSupply"), await ask(w, "ownerOf", [ID(w)])], [0n, 0n, "NoBadge"]);
  assert.equal(await ask(w, "drop", await drop(w)), "NoBadge");
});

test("the wallet gives it up, and nobody else does; what was signed before is worth nothing then", async () => {
  const w = await world();
  assert.equal(await ask(w, "giveUp", [w.vault]), "NoBadge");
  await ask(w, "claim", await claim(w));
  assert.equal(await ask(w, "giveUp", [w.vault], w.from(thief.address)), "NoBadge");
  const signed = await claim(w, { to: second });
  assert.equal(await ask(w, "giveUp", [w.vault], w.from(wallet.address)), undefined);
  assert.equal(await ask(w, "totalSupply"), 0n);
  assert.equal(await ask(w, "claim", signed), "BadSignature");
});

test("with a new owner's key the badge says so, and the old key can do nothing any more", async () => {
  const w = await world();
  await ask(w, "claim", await claim(w));
  const at = { chainId: CHAIN, vault: w.vault, nonce: 0, deadline: w.now + 600, action: V.actions.changeOwner(other.hash) };
  assert.equal((await w.call(AgentVault, w.vault, "changeOwner", [other.publicKey, other.sign(V.ownerMessage(at)), V.approve(owner, at)])).ok, true);
  assert.deepEqual(await ask(w, "badgeOf", [w.vault]), [wallet.address, BigInt(w.now), owner.hash, false]);
  assert.match(JSON.stringify(await looks(w)), /"Still the owner key","value":"no"/);
  assert.match((await looks(w)).svg, /the owner key has changed since/);
  assert.equal(await ask(w, "drop", await drop(w)), "BadSignature");
  assert.equal(await ask(w, "claim", await claim(w, { to: second })), "BadSignature");
  assert.equal(await ask(w, "claim", await claim(w, { key: other })), undefined); // the same wallet, with the new key
  assert.deepEqual(await ask(w, "badgeOf", [w.vault]), [wallet.address, BigInt(w.now), other.hash, true]);
  assert.deepEqual([await ask(w, "balanceOf", [wallet.address]), await ask(w, "totalSupply")], [1n, 1n]);
});

test("a wallet that is a contract says yes itself (EIP-1271), and an ordinary key with code behind it (EIP-7702) still can", async () => {
  const w = await world(), { Smart } = compile("tests").contracts;
  const good = { address: await w.deploy(Smart, [1]) }, bad = { address: await w.deploy(Smart, [0]) }, long = { address: await w.deploy(Smart, [2]) }, no = { address: await w.deploy(Smart, [3]) };
  const take = async (to) => ask(w, "claim", await claim(w, { to, signature: "0x1234" }));
  assert.equal(await take(bad), "BadWalletSignature");
  assert.equal(await take(long), "BadWalletSignature");
  assert.equal(await take(no), "BadWalletSignature");
  assert.equal(await take(good), undefined);
  assert.equal((await ask(w, "ownerOf", [ID(w)])).toLowerCase(), good.address);
  await w.evm.stateManager.putCode(createAddressFromString(wallet.address), hexToBytes(Smart.runtime));
  assert.equal(await ask(w, "claim", await claim(w)), undefined);
});

test("on a chain without the precompile there is no badge", async () => {
  const w = await world();
  w.evm.precompiles.delete("786c617965720000000000000000000000000100");
  assert.match(await ask(w, "claim", await claim(w)), /BadSignature/);
});

// ---- what a wallet shows

const plain = (uri) => Buffer.from(uri.split(",")[1], "base64").toString();
async function looks(w, vault = w.vault) {
  const uri = await ask(w, "tokenURI", [BigInt(vault)]); assert.match(uri, /^data:application\/json;base64,[A-Za-z0-9+/]+=*$/);
  const d = JSON.parse(plain(uri)); assert.match(d.image, /^data:image\/svg\+xml;base64,[A-Za-z0-9+/]+=*$/);
  return { ...d, svg: plain(d.image) };
}

test("what a wallet shows comes from the chain and is right", async () => {
  const w = await world();
  await ask(w, "claim", await claim(w));
  const d = await looks(w), v = w.vault.toLowerCase(), day = new Date(w.now * 1000).toISOString().slice(0, 10);
  assert.equal(d.name, `Agent vault ${v.slice(0, 6)}…${v.slice(-4)}`);
  assert.deepEqual(Object.fromEntries(d.attributes.map((a) => [a.trait_type, a.value])), { Vault: v, "Owner key": "ML-DSA-65", "Owner key hash": owner.hash, "Signed on": day, "Still the owner key": "yes" });
  assert.equal(d.external_url, `https://x402-doctor.fizzl.eu/vault#${v}`);
  assert.match(d.svg, /^<svg [^]*<\/svg>$/);
  assert.equal(d.svg.split("<").length, d.svg.split(">").length);
  assert.ok(d.svg.includes(`agent vault ${v.slice(0, 6)}…${v.slice(-4)}`) && d.svg.includes(`X Layer, ${day}`));
  // The example on /vault is this picture, of the demo vault.
  const example = readFileSync(new URL("../../../public/media/vault-badge.svg", import.meta.url), "utf8");
  assert.equal(example, d.svg.replace(`${v.slice(0, 6)}…${v.slice(-4)}`, "0x1676…461f").replace(day, "2027-01-03"));
});

test("the date is right on every kind of day, and base64 at every length", async () => {
  const w = await world();
  for (const iso of ["2027-01-01", "2027-02-28", "2027-03-01", "2027-12-31", "2028-02-29", "2028-03-01", "2030-10-09", "2099-12-31", "2100-02-28", "2100-03-01", "2400-02-29"]) for (const second of [0, 86399]) {
    w.now = Date.parse(iso) / 1000 + second;
    if (await ask(w, "totalSupply")) await ask(w, "drop", await drop(w));
    assert.equal(await ask(w, "claim", await claim(w)), undefined);
    assert.equal((await looks(w)).attributes[3].value, iso);
  }
});

test("its code is the same on every factory but for one address", () => {
  const { runtime, immutables } = compile("src", { code: true }).contracts.VaultBadge;
  assert.ok(runtime.length / 2 - 1 < 24576 && immutables.length);
  for (const { start, length } of immutables) assert.equal(runtime.slice(2 + 2 * start, 2 + 2 * (start + length)), "00".repeat(length));
  assert.equal(keccak256(runtime).length, 66);
});
