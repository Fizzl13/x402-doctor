// The public recipe pages (/recipes): every recipe is there, every page is complete, and nothing of a template shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { RECIPES, IMPROVEMENTS } = require('../lib/recipes');
const { checkAccepts } = require('../lib/diagnose');
const { GROUPS, recipeBook } = require('../lib/recipe-book');
const { recipePaths, recipesJson } = require('../lib/recipe-pages');
const { sitemapUrls } = require('../lib/indexnow');
const { createApp } = require('../server');

test('every recipe has a page; every page has a fix, a group and an address of its own', () => {
  const book = recipeBook();
  const missing = [
    ...RECIPES.filter((r) => !book.some((b) => b.recipe === r.key && b.status !== 'info')).map((r) => r.key),
    ...IMPROVEMENTS.filter((r) => !book.some((b) => b.recipe === r.key && b.status === 'info')).map((r) => `${r.key} (improvement)`),
  ];
  assert.deepEqual(missing, [], 'add an entry to lib/recipe-book.js');
  assert.equal(new Set(book.map((b) => b.slug)).size, book.length);
  assert.equal(new Set(book.map((b) => b.title)).size, book.length);
  for (const b of book) {
    assert.match(b.slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(b.fix && b.fix.steps.length, `${b.slug} has no fix`);
    assert.ok(GROUPS.some((g) => g.id === b.group), b.slug);
    const text = [b.title, b.fix.title, b.fix.why, ...b.fix.steps].join('\n');
    assert.doesNotMatch(text, /undefined|\[object|NaN|null/, b.slug);
  }
  for (const g of GROUPS) assert.ok(book.some((b) => b.group === g.id), g.id);
});

// The made-up values in the examples ("<your …>", TheFacilitatorsSponsorAccount), filled in as a seller would.
const EVM = '0x6B0F4651eD42893ab58139938175E4a69f175F25';
const ALGO = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAY5HFKQ';
const CCD = '4HxSuKYFJw4wZaDFt3buyTTX7kogz3SxWTnXwvBDAHbq9poqQJ';
function filledIn(option) {
  const o = structuredClone(option);
  const soon = Math.floor(Date.now() / 1000);
  for (const at of [o, o.extra || {}]) {
    for (const [k, v] of Object.entries(at)) {
      if (k === 'feePayer') at[k] = /^algorand/.test(o.network) ? ALGO : /^ccd/.test(o.network) ? CCD : v;
      else if (typeof v === 'string' && /^(<|0xYour)/.test(v)) at[k] = /Id$/.test(k) ? '123' : k === 'captureDeadline' ? soon + 3600 : k === 'refundDeadline' ? soon + 7200 : EVM;
    }
  }
  return o;
}

test('an option that a page calls fixed passes Doctor\'s own check', () => {
  let seen = 0;
  for (const r of recipeBook()) {
    for (const c of r.fix.code) {
      let o;
      try { o = JSON.parse(c.snippet); } catch { continue; }
      const options = Array.isArray(o) ? o : o.accepts || (o.scheme ? [o] : []);
      if (!options.length) continue;
      seen++;
      const checks = [];
      checkAccepts(options.map(filledIn), checks);
      const bad = checks.filter((x) => (x.status === 'fail' || x.status === 'warn') && !/-payto$/.test(x.id)).map((x) => x.message);
      assert.deepEqual(bad, [], r.slug);
    }
  }
  assert.ok(seen > 20, `only ${seen} options seen`);
});

test('the sitemap names every recipe page', () => {
  const urls = sitemapUrls(fs.readFileSync(path.join(__dirname, '..', 'public', 'sitemap.xml'), 'utf8')).filter((u) => u.includes('/recipes'));
  assert.deepEqual(urls.sort(), recipePaths().map((p) => `https://x402-doctor.fizzl.eu${p}`).sort());
});

test('the list, each page and the JSON are served', async (t) => {
  const server = createApp({ allowPrivate: true }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.text() }; };
  const list = await get('/recipes');
  const { PACKS, CREDIT_USD, CREDIT_TTL_DAYS } = require('../lib/credits');
  const market = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'marketplace.json'), 'utf8'));
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // the plugin, the server and the prices in "Use it in Claude or Cursor" are the real ones
  const connect = [
    `/plugin install ${market.plugins.find((p) => p.name === 'x402-doctor').name}@${market.name}`,
    '<code>https://x402-doctor.fizzl.eu/mcp</code>', '--header &quot;Authorization: Bearer xdc_YOUR_KEY&quot;',
    '(<code>x402_fix</code>, $0.05)', `One x402 payment of $${PACKS['1000'].price} to <code>GET https://x402-doctor.fizzl.eu/api/v1/credits/1000</code>`,
    `with ${PACKS['1000'].credits.toLocaleString('en-US')} credits`, `A fix costs ${Math.round(0.05 / CREDIT_USD)}.`,
  ];
  assert.equal(CREDIT_TTL_DAYS, 365); // "valid for a year"
  assert.match(list.body, /<script src="\/recipes\.js\?v=\d+" defer>/);
  for (const text of connect) assert.ok(list.body.includes(text), text);
  assert.equal(list.status, 200);
  const descriptions = new Set();
  for (const r of recipeBook()) {
    assert.ok(list.body.includes(`href="/recipes/${r.slug}"`), r.slug);
    const page = await get(`/recipes/${r.slug}`);
    assert.equal(page.status, 200);
    assert.ok(page.body.includes(`<h1>${esc(r.title)}</h1>`), r.slug);
    assert.ok(page.body.includes(esc(r.message)), `${r.slug}: what Doctor says`);
    for (const s of r.fix.steps) assert.ok(page.body.includes(esc(s).replace(/`([^`]+)`/g, '<code>$1</code>')), `${r.slug}: ${s}`);
    for (const c of r.fix.code) assert.ok(page.body.includes(`<code>${esc(c.snippet)}</code>`), `${r.slug}: ${c.label}`);
    for (const text of connect) assert.ok(page.body.includes(text), `${r.slug}: ${text}`);
    assert.doesNotMatch(page.body, /\{\{[a-zA-Z]+\}\}/, `${r.slug}: a template name is left`);
    assert.ok(page.body.includes(`<link rel="canonical" href="https://x402-doctor.fizzl.eu/recipes/${r.slug}">`));
    assert.ok(page.body.includes(`property="og:url" content="https://x402-doctor.fizzl.eu/recipes/${r.slug}"`));
    const description = /<meta name="description" content="([^"]+)">/.exec(page.body)?.[1];
    assert.ok(description.length > 40, r.slug);
    descriptions.add(description);
  }
  assert.equal(descriptions.size, recipeBook().length, 'a description of its own for each page');
  assert.doesNotMatch(list.body, /\{\{|<!--recipes-->/);
  const unknown = await get('/recipes/%3Cscript%3Ealert(1)%3C%2Fscript%3E');
  assert.equal(unknown.status, 404);
  assert.doesNotMatch(unknown.body, /alert\(1\)/);
  assert.match(unknown.body, /<h1>Repair recipes for x402<\/h1>\s*<p class="sub"><b>There is no recipe at this address/);
  assert.doesNotMatch(list.body, /There is no recipe/);
  const raw = await fetch(`${base}/recipes.json`);
  assert.equal(raw.headers.get('access-control-allow-origin'), '*');
  const json = await raw.json();
  assert.deepEqual(json, JSON.parse(JSON.stringify(recipesJson())));
  assert.equal(json.recipes.length, recipeBook().length);
});
