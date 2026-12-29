// A still of /trust/city as the page draws it now, from the page's own code and a saved map of the city.
//   node media/city/still.js town.json out.png [width height] [yaw pitch distance x z]
// yaw and pitch in degrees; distance and the place it looks at (x z) in metres for a city of 544 m radius, scaled along with the city.
// Needs playwright-core or playwright (NODE_PATH may say where); CHROME_CHANNEL=chrome takes the Chrome of the machine. Only public/ and
// the map are loaded.
const http = require("http"), fs = require("fs"), path = require("path");
let chromium;
try { ({ chromium } = require("playwright-core")); } catch { ({ chromium } = require("playwright")); }

const [town, out, width = "1920", height = "1080", ...cam] = process.argv.slice(2);
const view = cam.length ? cam.map(Number) : [-126.3, 15.5, 740, 60, 60];
if (!town || !out || view.length !== 5 || view.some(Number.isNaN)) throw new Error("usage: still.js town.json out.png [width height] [yaw pitch distance x z]");

const pub = path.join(__dirname, "../../public");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".webp": "image/webp", ".woff2": "font/woff2" };
const css = "body>*:not(#view){display:none!important}";

const server = http.createServer((q, r) => {
  const u = q.url.split("?")[0];
  const f = u === "/api/trust/town" ? town : path.join(pub, u === "/trust/city" ? "town.html" : path.normalize("/" + u));
  if (!fs.existsSync(f) || !fs.statSync(f).isFile()) { r.writeHead(404); return r.end(); }
  r.writeHead(200, { "content-type": types[path.extname(f)] || "application/octet-stream" });
  r.end(fs.readFileSync(f));
});

(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  try {
    const page = await browser.newPage({ viewport: { width: Number(width), height: Number(height) }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // three.js only writes to the console when a shader doesn't compile, and leaves out what it should draw (all houses, say).
    page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text().slice(0, 300)); });
    await page.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
    await page.goto(`http://127.0.0.1:${server.address().port}/trust/city?quality=high`);
    await page.addStyleTag({ content: css });
    // Ready, or the page says why it can't show the city.
    await page.waitForFunction(() => window.__tc || document.querySelector("#loadText a"), null, { timeout: 120_000, polling: 250 });
    if (!(await page.evaluate(() => Boolean(window.__tc)))) throw new Error(`the page gave up: ${errors.join(" | ") || (await page.evaluate(() => document.querySelector("#loadText")?.textContent))}`);
    await page.evaluate(([yaw, pitch, d, x, z]) => { const { map, city } = window.__tc, k = city.plan.R / 544, rad = Math.PI / 180; city.still = true; if (city.dyn !== 1) { city.dyn = 1; city.resize(); } Object.assign(map, { yaw: yaw * rad, pitch: pitch * rad, d: d * k, x: x * k, z: z * k }); }, view);
    // Three pictures later the new camera, shadows and glow are all in it, however slow the machine is.
    await page.evaluate(() => new Promise((done) => { let n = 3; const next = () => (n-- ? requestAnimationFrame(next) : done()); next(); }));
    const png = await page.screenshot({ timeout: 120_000 });
    if (errors.length) throw new Error(`the page reported: ${errors.join(" | ")}`);
    // An empty evening sea takes well under a byte a dot, the city more.
    if (png.length < Number(width) * Number(height)) throw new Error(`only ${png.length} bytes: that is no picture of the city`);
    fs.writeFileSync(out, png);
    console.log(`${out}: ${width}x${height}, ${png.length} bytes`);
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
