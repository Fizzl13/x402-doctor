// Pictures of pages on a laptop and a phone, and what is wrong in them that a machine can see.
//
//   node pages.mjs <folder for the pictures> <url> [url...]      Behind a proxy it uses HTTPS_PROXY, but never for this machine
//
// Every page at 1280 and 390 pixels wide, to the bottom. Reported: errors in the page, sideways scrolling, pictures and files
// that didn't load or couldn't be reached. Look at the pictures too: a page can be broken without an error. The visitor counter is not called,
// so these visits don't count. Needs Playwright with Chromium.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const [folder, ...urls] = process.argv.slice(2);
if (!urls.length) { console.log("node pages.mjs <folder for the pictures> <url> [url...]"); process.exit(2); }
const { chromium } = createRequire(import.meta.url)("playwright");
fs.mkdirSync(folder, { recursive: true });
const proxy = process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY, bypass: "127.0.0.1,localhost" } } : {};
const browser = await chromium.launch(proxy);
const COUNTER = /^https:\/\/wallet\.fizzl\.eu\/s\.js/; // the visitor counter
let wrong = 0;
async function look(context, url, width) {
  const page = await context.newPage(), found = [];
  page.on("pageerror", (err) => found.push(`error: ${err.message.slice(0, 160)}`));
  page.on("requestfailed", (req) => { // not what the page or this script stopped by itself
    if (!COUNTER.test(req.url()) && !(req.failure()?.errorText === "net::ERR_ABORTED" && ["media", "fetch", "xhr"].includes(req.resourceType()))) found.push(`${req.failure()?.errorText ?? "failed"} ${req.url().slice(0, 120)}`);
  });
  page.on("response", (res) => { if (res.status() >= 400) found.push(`${res.status()} ${res.url().slice(0, 120)}`); });
  try {
    await page.goto(url, { waitUntil: "load", timeout: 30_000 });
    await page.evaluate(async () => { // past everything once, for what only loads or shows on the way
      for (let y = 0; y < document.documentElement.scrollHeight; y += innerHeight) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 80)); }
      scrollTo(0, 0);
    });
    await page.waitForTimeout(800);
    const { sideways, broken } = await page.evaluate(() => ({ sideways: document.documentElement.scrollWidth - innerWidth, broken: [...document.images].filter((i) => i.complete && !i.naturalWidth && i.currentSrc).map((i) => i.currentSrc.slice(0, 120)) }));
    if (sideways > 0) found.push(`scrolls ${sideways} px sideways`);
    for (const src of broken) found.push(`picture not shown: ${src}`);
    const name = `${url.replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-").replace(/-$/, "")}-${width}.png`;
    await page.screenshot({ path: path.join(folder, name), fullPage: true });
  } catch (err) { found.push(err.message.split("\n")[0].slice(0, 160)); }
  if (found.length) wrong++;
  console.log(`${found.length ? "LOOK" : "good"} ${width} ${url}${found.length ? `: ${[...new Set(found)].join(" | ")}` : ""}`);
  await page.close();
}
for (const width of [1280, 390]) {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 844 : 900 } });
  await context.route(COUNTER, (route) => route.abort());
  const left = [...urls];
  await Promise.all([0, 1, 2].map(async () => { while (left.length) await look(context, left.shift(), width); })); // three pages at a time
  await context.close();
}
await browser.close();
process.exit(wrong ? 1 : 0);
