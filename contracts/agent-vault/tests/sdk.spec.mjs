// X Layer's post-quantum SDK (xlayer-pqc/): the files are theirs, and a vault made before it was used here keeps its owner's key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { hexToBytes, keccak256, toHex } from "viem";
import { PRECOMPILE, askPrecompile, ownerKey, precompileSays } from "../vault.mjs";

const at = (f) => new URL(`../xlayer-pqc/${f}`, import.meta.url), bytes = (h) => new Uint8Array(hexToBytes(h));

test("the SDK's files are the ones its README names", () => {
  const rows = [...readFileSync(at("README.md"), "utf8").matchAll(/^\| `([^`]+)` \| `([0-9a-f]{64})` \|$/gm)];
  assert.equal(rows.length, 3);
  for (const [, file, sum] of rows) assert.equal(createHash("sha256").update(readFileSync(at(file))).digest("hex"), sum, file);
});

test("the same seed gives the key it gave before, and each accepts the other's signature", () => {
  const seed = Uint8Array.from({ length: 32 }, (_, i) => i), key = ownerKey(seed), before = ml_dsa65.keygen(seed), message = toHex("Only my key may change the rules.");
  assert.equal(key.publicKey, toHex(before.publicKey)); assert.equal(key.hash, keccak256(toHex(before.publicKey)));
  assert.equal(ml_dsa65.verify(bytes(key.sign(message)), bytes(message), before.publicKey), true);
  assert.notEqual(key.sign(message), key.sign(message)); // fresh randomness in every signature
});

test("the question to X Layer is key, signature and message in one, and only a 1 or a 0 is an answer", () => {
  const key = ownerKey(new Uint8Array(32).fill(7)), message = toHex("pay"), signature = key.sign(message);
  assert.equal(PRECOMPILE, "0x786C617965720000000000000000000000000100");
  assert.deepEqual(askPrecompile(key.publicKey, signature, message), { to: PRECOMPILE.toLowerCase(), data: `${key.publicKey}${signature.slice(2)}${message.slice(2)}` });
  assert.throws(() => askPrecompile(key.publicKey, signature.slice(0, -2), message), { code: "INVALID_LENGTH" });
  assert.throws(() => askPrecompile(key.publicKey, signature, "0xabc"), { code: "INVALID_HEX" });
  const word = (end) => `0x${end.padStart(64, "0")}`;
  assert.deepEqual([precompileSays(word("1")), precompileSays(word("0"))], [true, false]);
  for (const other of ["0x", "0x1", word("2"), undefined, null]) assert.throws(() => precompileSays(other));
});
