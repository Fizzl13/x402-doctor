// Compiles src/ to out/contracts.json (ABI and bytecode) and abis.mjs, and puts wallet.mjs in one file for the page, cli.mjs in one for an agent and
// owner-tool.mjs in one that an owner keeps. `node build.mjs --check` says whether what is committed is
// what the sources give. The compiler is pinned; its Yul optimizer is off (bug UnusedStoreEliminatorStaleOverlap in 0.8.13 – 0.9.0).
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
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

/** page.mjs (wallet.mjs, and a QR code) and all it needs in one file for the page (public/vendor/agent-vault.js), as window.AgentVault. */
export async function bundle() {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({ entryPoints: [`${here}page.mjs`], bundle: true, write: false, minify: true, format: "iife", globalName: "AgentVault", target: "es2022", legalComments: "eof", charset: "utf8" });
  return `// Built from contracts/agent-vault (npm run build): wallet.mjs with viem, @noble/post-quantum and uqr (QR codes), all MIT, and X Layer's post-quantum SDK (xlayer-pqc, MIT or Apache-2.0).\n${outputFiles[0].text}`;
}

/** cli.mjs and all it needs in one file that an agent runs (public/vault-agent.mjs). Not minified: who runs it can read it. */
export async function agentFile() {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({ absWorkingDir: here, entryPoints: [`${here}cli.mjs`], bundle: true, write: false, format: "esm", platform: "node", target: "node20", preserveSymlinks: true, legalComments: "eof", charset: "utf8" });
  return `// Built from contracts/agent-vault in https://github.com/Fizzl13/x402-doctor (npm run build): cli.mjs and agent.mjs, AGPL-3.0, with viem and @noble/post-quantum, both MIT, and X Layer's post-quantum SDK (xlayer-pqc, MIT or Apache-2.0).\n${outputFiles[0].text}`;
}

/** owner-tool.html with owner-tool.mjs in it: one file that needs nothing else. Its policy lets only this script run, and load nothing from anywhere. */
export async function ownerTool() {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({ absWorkingDir: here, stdin: { contents: 'import { start } from "./owner-tool.mjs"; start({ $: (id) => document.getElementById(id) });', resolveDir: here }, bundle: true, write: false, minify: true, format: "iife", target: "es2022", preserveSymlinks: true, legalComments: "eof", charset: "utf8" });
  const script = `\n// Built from contracts/agent-vault (npm run build): owner-tool.mjs and wallet.mjs, AGPL-3.0, with viem, @noble/post-quantum and uqr (QR codes), all MIT, and X Layer's post-quantum SDK (xlayer-pqc, MIT or Apache-2.0).\n${outputFiles[0].text}`;
  const page = readFileSync(`${here}owner-tool.html`, "utf8"), hash = (s) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
  const policy = `default-src 'none'; script-src ${hash(script)}; style-src ${hash(/<style>([\s\S]*?)<\/style>/.exec(page)[1])}; img-src data:; connect-src https: http://localhost:* http://127.0.0.1:*; base-uri 'none'; form-action 'none'`;
  return page.replace("{{POLICY}}", () => policy).replace("{{SCRIPT}}", () => script);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const built = compile(), text = JSON.stringify(built, null, 1) + "\n", { contracts } = built;
  const abis = `// Made by build.mjs from src/.\nexport const ABIS = ${JSON.stringify(Object.fromEntries(["AgentVault", "AgentVaultFactory", "SellerList"].map((n) => [n, contracts[n].abi])))};\nexport const BADGE = ${JSON.stringify(contracts.VaultBadge.abi)};\n`;
  const check = process.argv.includes("--check");
  const put = (path, what) => {
    if (!check) { mkdirSync(new URL(".", new URL(path, import.meta.url)), { recursive: true }); return writeFileSync(new URL(path, import.meta.url), what); }
    let have = ""; try { have = readFileSync(new URL(path, import.meta.url), "utf8"); } catch { /* not there */ }
    if (have !== what) { console.error(`${path} is not what the sources give: run npm run build`); process.exitCode = 1; }
  };
  put("out/contracts.json", text);
  put("abis.mjs", abis);
  put("../../public/vendor/agent-vault.js", await bundle());
  put("../../public/vault-agent.mjs", await agentFile());
  put("../../public/vault-owner-tool.html", await ownerTool());
  for (const [n, c] of Object.entries(JSON.parse(text).contracts)) if (!["MLDSA65"].includes(n)) console.log(n, c.size, "bytes");
}
