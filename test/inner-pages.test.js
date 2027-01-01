// The inner pages share one look (public/pages.css) and the home page's top bar and footer, and keep the pieces their
// scripts and the server fill in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const PAGES = ['trust', 'algorand', 'xrpl', 'stellar', 'xlayer', 'sellers', 'settlement', 'status', 'facilitators', 'limits', 'reputation', 'rob',
  'agent-wallet', 'concordium-agent', 'concordium-payto', 'concordium-proof', 'concordium-kit', 'quantum-check', 'tools'];
// The page without its own script (the last one in the body).
const markup = (html) => html.slice(0, html.search(/<script(?: type="module")?>(?![\s\S]*<script)/));
const between = (html, a, b) => html.slice(html.indexOf(a), html.indexOf(b, html.indexOf(a)) + b.length);
// status.html is also the home page of status.fizzl.eu, so its links are absolute.
const plain = (html) => html.replace(/ aria-current="page"/g, '').replaceAll('href="https://x402-doctor.fizzl.eu/', 'href="/').replace(/\s+/g, ' ');

test('the inner pages have the shared stylesheet and the home page\'s top bar and footer', () => {
  const home = read('index.html');
  const top = plain(between(home, '<header class="topbar">', '</header>'));
  const foot = plain(home.slice(home.lastIndexOf('<footer>'), home.lastIndexOf('</footer>') + 9));
  for (const p of PAGES) {
    const html = read(`${p}.html`);
    assert.match(html, /<link rel="stylesheet" href="\/pages\.css\?v=\d+">/, p);
    assert.ok(!/<style/.test(html), `${p}: no styles of its own`);
    assert.equal(plain(between(html, '<header class="topbar">', '</header>')), top, `${p}: top bar`);
    assert.equal(plain(html.slice(html.lastIndexOf('<footer>'), html.lastIndexOf('</footer>') + 9)), foot, `${p}: footer`);
    assert.equal((html.match(/<main>/g) || []).length, 1, p);
    assert.equal((html.match(/<h1/g) || []).length, 1, p);
    for (const t of ['div', 'section', 'details', 'p', 'ul', 'table']) assert.equal((markup(html).match(new RegExp(`<${t}[ >]`, 'g')) || []).length, (markup(html).match(new RegExp(`</${t}>`, 'g')) || []).length, `${p}: every <${t}> is closed`);
  }
});

test('every id a page\'s script asks for is on the page, and every picture exists', () => {
  for (const p of PAGES) {
    const html = read(`${p}.html`);
    const [body, script] = [markup(html), html.slice(markup(html).length)];
    const ids = new Set([...body.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    assert.equal(ids.size, [...body.matchAll(/\sid="([^"]+)"/g)].length, `${p}: an id is used twice`);
    for (const [, a, b] of script.matchAll(/\$\(['"]([\w-]+)['"]\)|getElementById\('([\w-]+)'\)/g)) assert.ok(ids.has(a || b) || script.includes(`id="${a || b}"`) || script.includes(`.id = '${a || b}'`), `${p}: #${a || b}`);
    for (const [, src] of body.matchAll(/src="(\/media\/[^"?]+)/g)) assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', src)), `${p}: ${src}`);
  }
});

test('the pieces the server fills in are still there', () => {
  const trust = read('trust.html');
  for (const s of ["Loading today's scan…", '"isAccessibleForFree": true,', '<!--trust-faq-->', '<!--trust-faq-ld-->']) assert.equal(trust.split(s).length, 2, s);
  for (const p of ['algorand', 'xrpl', 'stellar', 'xlayer']) {
    const html = read(`${p}.html`);
    assert.equal(html.split('<div class="v">…</div>').length, 5, p);
    assert.equal(html.split('<p class="note" id="updated"></p>').length, 2, p);
  }
});

test('the facilitator page (made by the server) has the same bar, footer and stylesheet, and every address in it is escaped', () => {
  const { renderFacilitatorPage } = require('../lib/facilitator-page');
  const home = read('index.html');
  const html = renderFacilitatorPage({
    enabled: true, url: 'https://x.test/facilitator', fee_payer: '<b>"payer', pricing: { settle: '20 free a day', credits: 'https://x.test/credits' },
    near: { asset: 'usdc', relayer: 'r.near', settle: '5 free a day' }, endpoints: {},
    today: { day: '2027-01-01', by_network: { 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': { settled: 1234, refused: 0, daily_max: 5000 } } },
  });
  assert.equal(plain(between(html, '<header class="topbar">', '</header>')), plain(between(home, '<header class="topbar">', '</header>')));
  assert.equal(plain(html.slice(html.lastIndexOf('<footer>'), html.lastIndexOf('</footer>') + 9)), plain(home.slice(home.lastIndexOf('<footer>'), home.lastIndexOf('</footer>') + 9)));
  assert.match(html, /<link rel="stylesheet" href="\/pages\.css\?v=\d+">/);
  assert.equal((html.match(/<\/head>/g) || []).length, 1);
  assert.match(html, /Fee payer <code>&lt;b&gt;&quot;payer<\/code>/);
  assert.match(html, /<td>Solana<\/td><td class="num">1,234<\/td><td class="num">0<\/td><td class="num">5,000<\/td>/);
  assert.doesNotMatch(html, /undefined|NaN|<td>NEAR/);
  for (const t of ['div', 'section', 'p', 'ul', 'li', 'table', 'svg', 'main']) assert.equal((html.match(new RegExp(`<${t}[ >]`, 'g')) || []).length, (html.match(new RegExp(`</${t}>`, 'g')) || []).length, t);
  const off = renderFacilitatorPage({ enabled: false, url: 'https://x.test/facilitator', fee_payer: null, near: null, pricing: {}, endpoints: {}, today: { day: '2027-01-01', by_network: {} } });
  assert.match(off, /switched off here/);
  assert.doesNotMatch(off, /undefined|NaN|<table/);
});
