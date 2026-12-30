// Does a test fail when a piece of the payment-id code is taken out? Every piece in takeout-pieces.mjs is taken out by
// itself, in a copy of the repository outside it, and the tests of that file run. A piece nobody misses is a rule without a
// test: write that test.
//
//   node takeout.mjs [part of a piece's name]      all pieces: a minute or two, six at a time (they mostly wait)
//
// Nothing here touches the repository or the network. A piece counts as caught when a test fails, or keeps waiting where it ends
// with the piece in place ("timedOut" says how many of the caught ones). A test file that crashes, or a run that never stops, is
// "unclear". Exit code 1 when a piece was missed, is unclear or is no longer in the code.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PIECES } from "./takeout-pieces.mjs";

const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const offline = new URL("./no-network.mjs", import.meta.url).href;
const TESTS = { "lib/payment-retry.js": "test/payment-retry.test.js", "lib/answer-store.js": "test/answer-recovery.test.js", "lib/mpp-pay.js": "test/mpp-pay.test.js", "lib/payment-rail.js": "test/payment-rail.test.js", "lib/payment-lock.js": "test/payment-lock.test.js", "lib/verdict-evidence.js": "test/verdict-evidence.test.js" };
const WORKERS = 6, MOST_MS = 60_000;

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "takeout-"));
process.on("exit", () => fs.rmSync(temp, { recursive: true, force: true }));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));
function copyOfRepo(n) {
  const dir = path.join(temp, String(n));
  fs.mkdirSync(dir);
  for (const name of ["lib", "test", "public"]) fs.cpSync(path.join(repo, name), path.join(dir, name), { recursive: true });
  for (const name of fs.readdirSync(repo)) if (/\.(js|json)$/.test(name)) fs.copyFileSync(path.join(repo, name), path.join(dir, name));
  // Read by the server, and never changed here.
  for (const name of ["node_modules", "contracts"]) fs.symlinkSync(path.join(repo, name), path.join(dir, name));
  return dir;
}
// Runs one test file; stops at the first test that fails. { test: its name, late: it didn't end }, { ended: how the run ended without one }, or null.
function failing(dir, test) {
  return new Promise((done) => {
    const env = { ...process.env, NODE_OPTIONS: `--import=${offline}` };
    delete env.NODE_TEST_CONTEXT;
    const run = spawn(process.execPath, ["--test", "--test-reporter=tap", "--test-timeout=8000", "--test-force-exit", test], { cwd: dir, env, detached: true });
    const stop = () => { try { process.kill(-run.pid, "SIGKILL"); } catch { /* it has ended */ } }; // the tests run in a process of their own
    let out = "", first = null, hung = false; // first: the first failure the runner reports, a crash or a timeout too
    run.stdout.on("data", (c) => {
      out += c;
      if (first || !(first = out.match(/^\s*not ok \d+ - (.*)\n([\s\S]*?)^\s*\.\.\.$/m))) return;
      const [, name, details] = first;
      first = path.basename(name) === path.basename(test) ? { ended: "the test file crashed" } : { test: name, late: /testTimeoutFailure/.test(details) };
      stop();
    });
    const late = setTimeout(() => { hung = true; stop(); }, MOST_MS);
    run.on("close", (code) => { clearTimeout(late); done(first ?? (hung ? { ended: "the test run didn't end" } : code === 0 ? null : { ended: `the test run ended with ${code}` })); });
  });
}

const wanted = PIECES.filter(([name]) => name.includes(process.argv[2] ?? ""));
if (!wanted.length) { console.log("no piece has that in its name"); process.exit(1); }
const dirs = Array.from({ length: Math.min(WORKERS, wanted.length) }, (_, n) => copyOfRepo(n));

// First the code as it is: a test that fails by itself would "catch" everything.
const testOf = ([, file, , , test]) => test ?? TESTS[file];
const files = [...new Set(wanted.map(testOf))];
const whole = await Promise.all(files.map((test) => failing(dirs[0], test)));
whole.forEach((why, i) => { if (why) console.log(`${files[i]} fails with nothing taken out: ${why.test ?? why.ended}`); });
if (whole.some(Boolean)) process.exit(1);

const count = { caught: 0, timedOut: 0, missed: 0, unclear: 0, changed: 0 };
let next = 0;
await Promise.all(dirs.map(async (dir) => {
  while (next < wanted.length) {
    const one = wanted[next++], [name, file, piece, instead] = one;
    const code = fs.readFileSync(path.join(repo, file), "utf8");
    if (code.split(piece).length !== 2) { count.changed++; console.log(`changed  ${name}: this code is no longer in ${file} exactly once`); continue; }
    fs.writeFileSync(path.join(dir, file), code.replace(piece, () => instead));
    const by = await failing(dir, testOf(one));
    fs.writeFileSync(path.join(dir, file), code);
    const what = !by ? "missed" : by.test ? "caught" : "unclear";
    count[what]++;
    if (by?.late) count.timedOut++;
    console.log(`${what.padEnd(8)} ${name}${by ? `: ${by.late ? "(didn't end) " : ""}${(by.test ?? by.ended).slice(0, 110)}` : ""}`);
  }
}));
console.log(JSON.stringify(count));
process.exit(count.missed || count.unclear || count.changed ? 1 : 0);
