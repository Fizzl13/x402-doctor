// The public recipe pages (/recipes): every recipe is there, every page is complete, and nothing of a template shows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { RECIPES, IMPROVEMENTS, buildFixes } = require('../lib/recipes');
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
const ACCOUNT = { eip155: EVM, algorand: ALGO, ccd: CCD, solana: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', stellar: 'GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN', xrpl: 'rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De', tron: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', cardano: 'addr1vx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzers66hrl8' };
// a fee payer is never the payout account itself
const FEE_PAYER = { [ACCOUNT.solana]: 'So11111111111111111111111111111111111111112', [CCD]: '3h5FxEBUs4x14GbB7MJDyQ1An12Lr7d74EkqAGsnUmpkh2vcaG' };
function filledIn(option) {
  const o = structuredClone(option);
  const account = ACCOUNT[String(o.network).split(':')[0]];
  const soon = Math.floor(Date.now() / 1000);
  for (const at of [o, o.extra || {}]) {
    for (const [k, v] of Object.entries(at)) {
      if (typeof v !== 'string' || !/^<|(your|the)(facilitator|payout|solana|stellar|xrpl|algorand|concordium|cardano|tron)/i.test(v)) continue;
      at[k] = k === 'captureDeadline' ? soon + 3600 : k === 'refundDeadline' ? soon + 7200 : /number/.test(v) ? 123 : k === 'agentId' ? '123' : k === 'feePayer' ? FEE_PAYER[account] || account : account;
    }
  }
  return o;
}
// The options in a snippet: a list, an option, a whole 402, or the fields to change in the example.
function optionsIn(snippet, example) {
  const json = /^[[{]/.test(snippet) ? snippet : /\n\n(\{[\s\S]*\})$/.exec(snippet)?.[1] || (/^"(amount|extra|network|scheme|asset|payTo)":/.test(snippet) ? `{${snippet}}` : null);
  let o;
  try { o = JSON.parse(json); } catch { return []; }
  if (!o) return [];
  if (json !== snippet && !o.accepts) return [{ ...example, ...o, extra: { ...example.extra, ...o.extra } }];
  return Array.isArray(o) ? o : o.accepts || (o.scheme ? [o] : []);
}

test('an option that a page calls fixed passes Doctor\'s own check', () => {
  let seen = 0;
  for (const r of recipeBook()) {
    for (const c of r.fix.code) {
      const options = optionsIn(c.snippet, r.option);
      if (!options.length) continue;
      seen++;
      const checks = [];
      checkAccepts(options.map(filledIn), checks);
      const bad = checks.filter((x) => x.status === 'fail' || x.status === 'warn').map((x) => x.message);
      assert.deepEqual(bad, [], `${r.slug}: ${c.label}`);
    }
  }
  assert.ok(seen >= 34, `only ${seen} options seen`);
  // USDC on BNB Chain has no EIP-3009, so the advice can't be to price in USDC there
  const bnb = recipeBook().find((r) => r.slug === 'token-without-eip3009').fix.steps[0];
  assert.match(bnb, /price in /);
  assert.doesNotMatch(bnb, /USDC/);
});

test('the domain in a repaired option is the one of its own token', () => {
  const option = { network: 'eip155:196', amount: '10000', payTo: EVM, maxTimeoutSeconds: 300, extra: {} };
  const extraOf = (o, id, message) => {
    const { fixes } = buildFixes({ url: 'https://api.example.com/v1/report', method: 'GET', overall: 'fail', checks: [{ id, status: 'fail', message, option: 0 }], challenge: { x402Version: 2, accepts: [o] }, probes: [] });
    return JSON.parse(fixes[0].code.find((c) => c.label === 'The option, fixed').snippet).extra;
  };
  const cases = [['upto', 'upto-proxy', 'The x402 upto proxy is not deployed on X Layer.'], ['batch-settlement', 'accepts[0]-extra', 'accepts[0]: "batch-settlement" needs extra.receiverAuthorizer'], ['auth-capture', 'accepts[0]-extra', 'accepts[0]: "auth-capture" needs extra.captureAuthorizer']];
  for (const [scheme, id, message] of cases) {
    const usdt0 = extraOf({ ...option, scheme, asset: '0x779ded0c9e1022225f8e0630b35a9b54be713736' }, id, message);
    assert.deepEqual([usdt0.name, usdt0.version], ['USD₮0', '1'], scheme);
    const usdc = extraOf({ ...option, scheme, asset: '0x74b7f16337b8972027f6196a17a631ac6de26d22' }, id, message);
    assert.deepEqual([usdc.name, usdc.version], ['USD Coin', '2'], scheme);
    assert.notEqual(extraOf({ ...option, scheme, asset: '0x1111111111111111111111111111111111111111' }, id, message).name, 'USD Coin', `${scheme}: an unknown token`);
  }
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
  // the paid audit is offered once on every page: on the list after the recipes, on a recipe after the free check
  const audit = (body) => body.split('<a class="btn" href="https://fizzl.eu/audit/">').length - 1;
  assert.equal(audit(list.body), 1);
  assert.ok(list.body.lastIndexOf('href="/recipes/') < list.body.indexOf('id="audit"') && list.body.indexOf('id="audit"') < list.body.indexOf('id="connect"'));
  assert.match(list.body, /within 3 working days\. .*€149 for one API, or €349 and I make the changes too\./); // as on fizzl.eu/audit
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
    assert.equal(audit(page.body), 1, `${r.slug}: the audit`);
    assert.ok(page.body.indexOf('Check my endpoint') < page.body.indexOf('id="audit"'), `${r.slug}: the free check comes first`);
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
  assert.equal(audit(unknown.body), 1);
  assert.doesNotMatch(list.body, /There is no recipe/);
  const raw = await fetch(`${base}/recipes.json`);
  assert.equal(raw.headers.get('access-control-allow-origin'), '*');
  const json = await raw.json();
  assert.deepEqual(json, JSON.parse(JSON.stringify(recipesJson())));
  assert.equal(json.recipes.length, recipeBook().length);
});
