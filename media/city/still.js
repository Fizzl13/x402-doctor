// A still of /trust/city as the page draws it now, from the page's own code and a saved atlas.
//   node media/city/still.js atlas.json out.png [width height] [angle distance height target]
// angle in degrees, distance and height in city radii, target in units above the ground. Needs playwright-core or playwright
// (NODE_PATH may say where); CHROME_CHANNEL=chrome takes the Chrome of the machine. Only public/ and the atlas are loaded.
const http = require("http"), fs = require("fs"), path = require("path");
let chromium;
try { ({ chromium } = require("playwright-core")); } catch { ({ chromium } = require("playwright")); }

const [atlas, out, width = "1920", height = "1080", ...cam] = process.argv.slice(2);
const view = cam.length ? cam.map(Number) : [128, 1.05, 0.24, 6];
if (!atlas || !out || view.length !== 4 || view.some(Number.isNaN)) throw new Error("usage: still.js atlas.json out.png [width height] [angle distance height target]");

const pub = path.join(__dirname, "../../public");
const types = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript" };
const MARK = "    controls.update();\n"; // in public/trust-city.js: the camera is set up here
const js = fs.readFileSync(path.join(pub, "trust-city.js"), "utf8");
if (!js.includes(MARK)) throw new Error("public/trust-city.js has changed: no place found for the camera");
const city = js.replace(MARK, "    controls.update(); window.__city = { camera, controls, R };\n");
const css = `.stage{position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;max-height:none!important;z-index:99999;margin:0!important;border:0!important;border-radius:0!important;background-color:#020708}
.stage>*:not(.view),.view>*:not(canvas){visibility:hidden!important}.view,.view canvas{position:absolute!important;inset:0!important;width:100%!important;height:100%!important}`;

const server = http.createServer((q, r) => {
  const u = q.url.split("?")[0];
  let body = null;
  if (u === "/api/trust/atlas") body = fs.readFileSync(atlas);
  else if (u === "/trust-city.js") body = city;
  else {
    const f = path.join(pub, u === "/trust/city" ? "trust-city.html" : path.normalize("/" + u));
    if (fs.existsSync(f) && fs.statSync(f).isFile()) body = fs.readFileSync(f);
  }
  r.writeHead(body === null ? 404 : 200, { "content-type": u === "/trust/city" ? "text/html" : u.startsWith("/api/") ? "application/json" : types[path.extname(u)] || "application/octet-stream" });
  r.end(body === null ? "" : body);
});

(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined, args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"] });
  try {
    const page = await browser.newPage({ viewport: { width: Number(width), height: Number(height) }, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    // three.js only writes to the console when a shader doesn't compile, and leaves out what it should draw (all towers, say).
    // The fonts of the page are blocked below; that is the one message to expect.
    page.on("console", (m) => { if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) errors.push(m.text().slice(0, 300)); });
    await page.route((u) => u.hostname !== "127.0.0.1", (r) => r.abort());
    await page.goto(`http://127.0.0.1:${server.address().port}/trust/city?quality=high`);
    await page.addStyleTag({ content: css });
    await page.waitForFunction(() => window.__city && document.getElementById("msg").hidden, null, { timeout: 120_000 });
    await page.evaluate(([angle, distance, up, target]) => {
      dispatchEvent(new Event("resize"));
      const { camera, controls, R } = window.__city, a = (angle * Math.PI) / 180;
      controls.enableDamping = false;
      controls.target.set(0, target, 0);
      camera.position.set(Math.cos(a) * distance * R, up * R, Math.sin(a) * distance * R);
      controls.update();
    }, view);
    // Three pictures later the new camera, size and glow are all in it, however slow the machine is.
    await page.evaluate(() => new Promise((done) => { let n = 3; const next = () => (n-- ? requestAnimationFrame(next) : done()); next(); }));
    const png = await page.screenshot({ timeout: 120_000 });
    if (errors.length) throw new Error(`the page reported: ${errors.join(" | ")}`);
    // At 1920x1080 the empty night takes about 0.6 byte a dot, the city 1.4.
    if (png.length < Number(width) * Number(height)) throw new Error(`only ${png.length} bytes: that is no picture of the city`);
    fs.writeFileSync(out, png);
    console.log(`${out}: ${width}x${height}, ${png.length} bytes`);
  } finally {
    await browser.close();
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
