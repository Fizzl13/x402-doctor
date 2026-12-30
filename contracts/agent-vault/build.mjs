// Compiles src/ to out/contracts.json (ABI and bytecode). `node build.mjs --check` says whether what is committed is
// what the sources give. The compiler is pinned; its Yul optimizer is off (bug UnusedStoreEliminatorStaleOverlap in 0.8.13 – 0.9.0).
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const solc = createRequire(import.meta.url)("solc");

const here = fileURLToPath(new URL(".", import.meta.url));
export const SETTINGS = { optimizer: { enabled: true, runs: 10000, details: { yul: false } }, evmVersion: "cancun", metadata: { bytecodeHash: "none", appendCBOR: false } };

// { compiler, settings, contracts }. With { code: true } also what stands on chain, and where its immutables go: for scripts/check.mjs.
export function compile(dir = "src", { code = false } = {}) {
  const files = readdirSync(here + dir).filter((f) => f.endsWith(".sol")).sort();
  const sources = Object.fromEntries(files.map((f) => [f, { content: readFileSync(`${here}${dir}/${f}`, "utf8") }]));
  const out = JSON.parse(solc.compile(JSON.stringify({ language: "Solidity", sources, settings: { ...SETTINGS, outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"] } } } })));
  const bad = (out.errors ?? []).filter((e) => e.severity !== "info");
  if (bad.length) throw new Error(bad.map((e) => e.formattedMessage).join("\n"));
  const contracts = {};
  for (const f of files) for (const [name, c] of Object.entries(out.contracts[f] ?? {})) if (c.evm.bytecode.object) contracts[name] = { abi: c.abi, bytecode: `0x${c.evm.bytecode.object}`, ...(code ? { runtime: `0x${c.evm.deployedBytecode.object}`, immutables: Object.values(c.evm.deployedBytecode.immutableReferences ?? {}).flat() } : dir === "src" ? { size: c.evm.deployedBytecode.object.length / 2 } : { runtime: `0x${c.evm.deployedBytecode.object}` }) };
  return { compiler: solc.version(), settings: SETTINGS, contracts };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const text = JSON.stringify(compile(), null, 1) + "\n", path = `${here}out/contracts.json`;
  if (process.argv.includes("--check")) {
    if (readFileSync(path, "utf8") !== text) { console.error("out/contracts.json is not what src/ gives: run npm run build"); process.exit(1); }
  } else { mkdirSync(`${here}out`, { recursive: true }); writeFileSync(path, text); }
  for (const [n, c] of Object.entries(JSON.parse(text).contracts)) if (!["MLDSA65"].includes(n)) console.log(n, c.size, "bytes");
}
