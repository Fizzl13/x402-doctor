// The public recipe pages (/recipes): every recipe is there, every page is complete, and nothing of a template shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { RECIPES, IMPROVEMENTS } = require('../lib/recipes');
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
  assert.equal(list.status, 200);
  const descriptions = new Set();
  for (const r of recipeBook()) {
    assert.ok(list.body.includes(`href="/recipes/${r.slug}"`), r.slug);
    const page = await get(`/recipes/${r.slug}`);
    assert.equal(page.status, 200);
    assert.doesNotMatch(page.body, /\{\{[a-zA-Z]+\}\}/, `${r.slug}: a template name is left`);
    assert.ok(page.body.includes(`<link rel="canonical" href="https://x402-doctor.fizzl.eu/recipes/${r.slug}">`));
    assert.ok(page.body.includes(`property="og:url" content="https://x402-doctor.fizzl.eu/recipes/${r.slug}"`));
    const description = /<meta name="description" content="([^"]+)">/.exec(page.body)?.[1];
    assert.ok(description.length > 40, r.slug);
    descriptions.add(description);
  }
  // the plugin, the server and the key's price on the page are the real ones
  const market = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.claude-plugin', 'marketplace.json'), 'utf8'));
  assert.ok(list.body.includes(`/plugin install ${market.plugins.find((p) => p.name === 'x402-doctor').name}@${market.name}`));
  const { PACKS, CREDIT_USD, CREDIT_TTL_DAYS } = require('../lib/credits');
  assert.deepEqual([Number(PACKS['1000'].price), PACKS['1000'].credits, Math.round(0.05 / CREDIT_USD), CREDIT_TTL_DAYS], [0.8, 1000, 50, 365]);
  assert.equal(descriptions.size, recipeBook().length, 'a description of its own for each page');
  assert.doesNotMatch(list.body, /\{\{|<!--recipes-->/);
  const unknown = await get('/recipes/%3Cscript%3Ealert(1)%3C%2Fscript%3E');
  assert.equal(unknown.status, 404);
  assert.doesNotMatch(unknown.body, /alert\(1\)/);
  assert.match(unknown.body, /<h1>Repair recipes for x402<\/h1>/);
  const json = JSON.parse((await get('/recipes.json')).body);
  assert.deepEqual(json, JSON.parse(JSON.stringify(recipesJson())));
  assert.equal(json.recipes.length, recipeBook().length);
});
