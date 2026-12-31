// The payment-id code is written here (lib/payment-lock.js, payment-retry.js, payment-rail.js, answer-store.js, verdict-evidence.js) and what goes with it in the browser (pay-again.js), and copied to presign-guard
// (src/, ES modules) and ichimoku-signal (the root), with its tests. Only the paths and the way of importing differ. A
// change is made here and then copied, never in a copy.
//
//   node copies.mjs [--write] <folder of presign-guard> <folder of ichimoku-signal>
//
// Without --write it only says which files differ (exit code 1). Leave a folder out as "-".
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2).filter((a) => a !== "--write"), write = process.argv.includes("--write");
if (args.length !== 2 || args.every((a) => a === "-")) { console.log("node copies.mjs [--write] <folder of presign-guard, or -> <folder of ichimoku-signal, or ->"); process.exit(2); }
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const read = (file) => fs.readFileSync(path.join(repo, file), "utf8");
const FILES = "payment-lock|payment-retry|payment-rail|answer-store|verdict-evidence|pay-again|fizzl-vault";
function must(good, what) { if (!good) { console.log(`copies.mjs has to learn something new: ${what}`); process.exit(2); } }
const without = (text, pattern, what) => { const left = text.split("\n").filter((l) => pattern.test(l)); must(!left.length, `${what}: ${left[0]}`); return text; };

// CommonJS to ES modules, for the few forms these files use.
function esm(text, { source }) {
  let out = text.replace(/^(['"])use strict\1;\n\n?/gm, "")
    .replace(/^const (\{[^}]*\}|\w+) = require\(['"]([^'"]+)['"]\);/gm, (_, names, from) => `import ${names.trim().replace(/(\w+): (\w+)/g, "$1 as $2")} from "${source && from.startsWith("./") ? `${from}.js` : from}";`)
    .replace(/\{ createClient: connect \} : require\(['"]redis['"]\)/g, '{ createClient: connect } : await import("redis")')
    .replace(/require\(['"]node:crypto['"]\)\./g, "crypto.").replaceAll("createRequire(__filename)", "createRequire(import.meta.url)")
    .replace(/^module\.exports = (\{.*\});$/gm, "export $1;");
  return without(out, /require\(|module\.exports/, "a line that is still CommonJS");
}
function code(file, to) {
  const out = read(`lib/${file}`).replace(new RegExp(`lib/(${FILES})\\.js`, "g"), (_, name) => `${to}${name}.js`)
    .replaceAll("lib/mpp-pay.js", to ? `${to}mpp-pay.cjs` : "mpp-pay.js").replaceAll(" (lib/after-end.js)", "").replaceAll(" (lib/buy/once.js)", " (x402 Doctor's Fizzl Buy)").replaceAll("(lib/sealed-delivery.js)", "(x402 Doctor's)");
  return without(out, /lib\//, "a path the other repository doesn't have");
}

// The tests: payment-rail's, payment-lock's and verdict-evidence's as they are, payment-retry's without the one about the README's example, and from
// answer-recovery's (Fizzl Pay) the ones about the store.
function block(text, name) {
  const at = text.indexOf(name);
  must(at > 0, `no test "${name}"`);
  return text.slice(text.lastIndexOf("\ntest(", at) + 1, text.indexOf("\n});\n", at) + 5);
}
function tests() {
  const retry = read("test/payment-retry.test.js"), recovery = read("test/answer-recovery.test.js");
  const readme = block(retry, "the Express example given to sellers does what it says");
  const redis = recovery.indexOf("// A Redis of our own");
  must(redis > 0, "the tests' own Redis");
  const store = `// %s: where the answers for a payment id are kept outside the process.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { redisAnswerStore, seal, open, nameOf } = require('../lib/answer-store');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 15_000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await wait(5); assert.ok(f(), 'timed out'); };
const quiet = { warn() {}, log() {} };

${recovery.slice(redis, recovery.indexOf("\ntest(", redis))}
${["the store writes a payment id only once", "the store: no URL is no store", "the store counts answers that wait", "the store takes a limited number of bytes"].map((name) => block(recovery, name)).join("\n")}`;
  return {
    "payment-id": ["payment-retry", retry.replace(retry.includes(`${readme}\n`) ? `${readme}\n` : readme, "").replace("// payment-retry.js: x402", "// %s: x402").replace("lib/mpp-pay.js settles", "the MPP code settles")],
    "payment-rail": ["payment-rail", read("test/payment-rail.test.js")],
    "payment-lock": ["payment-lock", read("test/payment-lock.test.js")],
    "verdict-evidence": ["verdict-evidence", read("test/verdict-evidence.test.js")],
    "pay-again": ["pay-again", read("test/pay-again.test.js")],
    "answer-store": ["answer-store", store.replaceAll("require('node:crypto').", "crypto.")],
  };
}
const testFor = (text, file, from, to) => without(text.replace("%s", file)
  .replace(new RegExp(`\\.\\./lib/(${FILES})(?=['"])`, "g"), from)
  .replace(/\blib\/(payment-lock|payment-rail|answer-store|payment-retry|verdict-evidence)/g, `${to}$1`), /lib\//, "a path the other repository doesn't have");

let differ = 0;
function put(folder, file, text) {
  const at = path.join(folder, file), old = fs.existsSync(at) ? fs.readFileSync(at, "utf8") : null;
  if (old === text) return console.log(`same     ${at}`);
  if (write) fs.writeFileSync(at, text); else differ++;
  console.log(`${write ? "written " : "differs "} ${at}`);
}
const [presign, ichimoku] = args;
for (const file of ["payment-lock.js", "payment-retry.js", "payment-rail.js", "answer-store.js", "verdict-evidence.js", "pay-again.js"]) {
  if (presign !== "-") put(presign, `src/${file}`, esm(code(file, "src/"), { source: true }));
  if (ichimoku !== "-") put(ichimoku, file, code(file, ""));
}
for (const [name, [file, text]] of Object.entries(tests())) {
  if (presign !== "-") put(presign, `test/${name}.test.mjs`, esm(testFor(text, `src/${file}.js`, "../src/$1.js", "src/"), { source: false }));
  if (ichimoku !== "-") put(ichimoku, `test/offline/${name}.test.js`, testFor(text, `${file}.js`, "../../$1", ""));
}
process.exit(differ ? 1 : 0);
